export const browserToolDescriptions = {
  list_pages: 'list_pages() returns {status: "ok", pages: [{pageId, windowId, title, url, active}]}.',
  evaluate_script: 'evaluate_script({pageId, function: "() => document.body.innerText", args?, timeout?}) runs a sync or async function on the selected page and returns {status: "ok", value} or an error. Timeout is in milliseconds.',
} as const;

export type BrowserToolName = keyof typeof browserToolDescriptions;
export type InvokeBrowserTool = (name: BrowserToolName, args: unknown, signal: AbortSignal) => Promise<unknown>;

export function browserToolError(code: string, message: string, progress: 'not_executed' | 'unknown' = 'not_executed') {
  return { status: 'error', code, message, progress } as const;
}