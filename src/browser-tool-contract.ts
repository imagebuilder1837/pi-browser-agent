import type { ImageContent } from '@earendil-works/pi-ai';

export type ScreenshotResult = { status: 'ok'; width: number; height: number; image: ImageContent };

export const browserToolDescriptions = {
  list_pages: 'list_pages() lists ordinary pages in all windows: {pages: [{pageId, windowId, title, url, active}]}.',
  new_page: 'new_page({url, windowId?, timeout?}) opens a background tab and reports its pageId and initial navigation. Defaults to the Run window.',
  navigate_page: 'navigate_page({pageId, type?, url?, timeout?, ignoreCache?, initScript?, handleBeforeUnload?}) navigates by url, back, forward, or reload. Reports the document change separately from readiness. initScript runs in new main documents during a URL navigation or reload; handleBeforeUnload accepts "accept" or "dismiss".',
  close_page: 'close_page({pageId}) closes an ordinary tab when its window has another tab.',
  select_page: 'select_page({pageId, bringToFront: true}) activates the tab and separately reports bringing its window to the foreground.',
  evaluate_script: 'evaluate_script({pageId, function: "() => document.body.innerText", args?, timeout?, dialogAction?}) runs a sync or async main-document function and returns {value}. Pass an element as {uid} in args. dialogAction is "accept", "dismiss", or a prompt answer.',
  wait_for: 'wait_for({pageId, text, visible?, timeout?}) waits across navigation for any candidate in a nonempty text array; returns {text}. Matching is case-sensitive. Set visible:true to require shown content.',
  take_snapshot: 'take_snapshot({pageId}) returns {snapshot}, the main document accessibility tree with element uids. Rediscover stale uids with another snapshot.',
  take_screenshot: 'take_screenshot({pageId, fullPage?, uid?}) captures the current viewport, the full page with fullPage:true, or an element with uid (which may scroll it into view). Full page and element are mutually exclusive. Returns {width, height, imageIndex} on success: actual PNG pixel dimensions and the one-based image index in the Code Mode result. Images are attached separately for image-capable models.',
  click_at: 'click_at({pageId, x, y, dblClick?}) clicks within the current main viewport, in CSS pixels from its top left. Out-of-bounds coordinates fail. Convert screenshot pixels to CSS pixels before using them.',
  click: 'click({pageId, uid, dblClick?}) clicks a hit-tested element or selects a particular native single-select option.',
  fill: 'fill({pageId, uid, value}) fills a native text box, textarea, single select, checkbox ("true"/"false") or radio ("true"). Select labels match exactly; click a candidate uid to disambiguate duplicate labels.',
  fill_form: 'fill_form({pageId, elements: [{uid, value}]}) fills in order, stops at the first obstruction and reports completed, current and unattempted items.',
  hover: 'hover({pageId, uid}) moves the pointer over a hit-tested element.',
  press_key: 'press_key({pageId, key}) sends a key or chord such as Enter or Control+A to the page.',
  type_text: 'type_text({pageId, text}) inserts text at the focused editable position in the main document.',
  handle_dialog: 'handle_dialog({pageId, dialogId, action, promptText?}) accepts or dismisses the specified dialog. A dialog_pending result includes the dialogId and can be handled in the same script.',
} as const;

export type BrowserToolName = keyof typeof browserToolDescriptions;
export type InvokeBrowserTool = (name: BrowserToolName, args: unknown, signal: AbortSignal) => Promise<unknown>;

export function browserToolError(code: string, message: string, progress: 'not_executed' | 'unknown' | 'confirmed' = 'not_executed') {
  return { status: 'error', code, message, progress } as const;
}
