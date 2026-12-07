import { browserToolInvoker } from '../../src/browser-tool-client.ts';
import type { BrowserToolName } from '../../src/browser-tool-contract.ts';
import { executeCode } from '../../src/codemode.ts';

const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
chrome.runtime.onMessage.addListener(message => {
  if (message.kind === 'run-browser-tool-fixture') void run(message);
});

async function run({ tabId, windowId, local }: { tabId: number; windowId: number; local: string }) {
  const evidence: Record<string, unknown> = { edge: navigator.userAgent, stages: [] };
  const stages = evidence.stages as unknown[];
  const primary = browserToolInvoker({ sessionId: 'edge-primary', windowId });
  const other = browserToolInvoker({ sessionId: 'edge-other', windowId });
  const call = (name: BrowserToolName, args?: object, invoke = primary) => invoke(name, args, new AbortController().signal) as Promise<any>;
  const success = (receipt: any, at: string) => {
    assert(receipt?.status === 'ok', `${at}: ${JSON.stringify(receipt)}`);
    return receipt;
  };
  const focus = async (stage: string, active: number) => {
    const observed = await chrome.runtime.sendMessage({ kind: 'observe-fixture-focus', windowId });
    assert(observed.active === active && observed.focused, `${stage}: ${JSON.stringify(observed)}`);
    stages.push({ stage, focused: observed.focused, expectedTabActive: true });
  };
  try {
    await focus('before', tabId);
    const opened = success(await call('new_page', { url: `${local}?actions-1` }), 'open');
    const { pageId } = opened;
    const args = { pageId };
    const evaluate = async (fn: string, extras = {}) => success(await call('evaluate_script', { ...args, function: fn, ...extras }), fn).value;
    const snapshot = async () => success(await call('take_snapshot', args), 'snapshot').snapshot as string;
    const uid = (tree: string, title: string) => {
      const line = tree.split('\n').find(line => line.includes(` "${title}"`));
      const result = line?.match(/uid=(\S+)/)?.[1];
      assert(result, `missing ${title} in ${tree}`);
      return result!;
    };
    const event = async (type: string, id: string) => (await evaluate('() => fixtureEvents')).find((item: any) => item.type === type && item.id === id && item.trusted);
    assert(opened.navigation.status === 'committed' && opened.readiness.status === 'ready', JSON.stringify(opened));
    const first = await snapshot();
    const click = uid(first, 'Snapshot target');
    const text = uid(first, 'Fixture text');
    const choices = uid(first, 'Fixture choices');
    assert(uid(await snapshot(), 'Snapshot target') === click, 'Snapshot UID changed for the same node');
    const foreign = await call('click', { ...args, uid: click }, other);
    assert(foreign.code === 'STALE_REFERENCE', JSON.stringify(foreign));
    success(await call('click', { ...args, uid: click }), 'first cold click');
    const firstClick = await event('click', 'click');
    assert(firstClick, 'Cold page did not receive a trusted click');
    stages.push({ stage: 'first click after new_page', event: firstClick });
    await focus('after new page and click', tabId);
    success(await call('fill', { ...args, uid: uid(first, 'Fixture checkbox'), value: 'true' }), 'checkbox fill');
    assert(await evaluate('() => document.querySelector("#checked").checked'), 'Checkbox did not change');
    const partial = await call('fill_form', { ...args, elements: [
      { uid: text, value: 'hello' }, { uid: choices, value: 'Duplicate' }, { uid: text, value: 'should never run' },
    ] });
    assert(partial.code === 'AMBIGUOUS_OPTION' && partial.form.completed.length === 1 && partial.form.current.index === 1 &&
      partial.form.unattempted[0]?.index === 2 && partial.candidates[1]?.group === 'Second', JSON.stringify(partial));
    assert(await evaluate('() => document.querySelector("#text").value') === 'hello', 'Partial form did not keep confirmed first edit');
    success(await call('click', { ...args, uid: partial.candidates[1].uid }), 'choose specific duplicate');
    assert(await evaluate('() => document.querySelector("#choices").value') === 'two', 'Wrong duplicate selected');
    const trustedInput = await event('input', 'text');
    assert(trustedInput, 'Text fill did not deliver a trusted input');
    success(await call('press_key', { ...args, key: 'Control+A' }), 'select by chord');
    success(await call('type_text', { ...args, text: 'typed 文' }), 'typing');
    assert(await evaluate('() => document.querySelector("#text").value') === 'typed 文', 'Keyboard and typing did not replace text');
    success(await call('hover', { ...args, uid: uid(first, 'Hover target') }), 'scroll and hover');
    const hover = await event('pointerover', 'hover');
    assert(hover, 'Hover did not deliver a trusted pointerover');
    stages.push({ stage: 'form and input', confirmedFields: partial.form.completed.length, key: await event('keydown', 'text'), hover, trustedInput });
    success(await call('wait_for', { ...args, text: ['Hidden needle'] }), 'wait hidden');
    assert((await call('wait_for', { ...args, text: ['Hidden needle'], visible: true, timeout: 500 })).code === 'TIMEOUT', 'Hidden text matched visible wait');
    success(await call('wait_for', { ...args, text: ['Hover target'], visible: true }), 'wait offscreen visible');
    const moved = success(await call('navigate_page', { ...args, url: `${local}?actions-2`, initScript: 'window.fixtureInit = "started";' }), 'navigate');
    assert(moved.initScript.execution === 'observed' && moved.initScript.cleanup === 'removed', JSON.stringify(moved));
    assert(await evaluate('() => window.fixtureInit') === 'started', 'Init script effect missing');
    const stale = await call('click', { ...args, uid: click });
    assert(stale.code === 'STALE_REFERENCE', JSON.stringify(stale));
    const after = uid(await snapshot(), 'Snapshot target');
    success(await call('click', { ...args, uid: after }), 'first post-navigation click');
    const postNavigationClick = await event('click', 'click');
    assert(postNavigationClick, 'New document did not receive a trusted first click');
    stages.push({ stage: 'first click after navigation', event: postNavigationClick, init: moved.initScript });
    success(await call('navigate_page', { ...args, type: 'reload', ignoreCache: true }), 'reload');
    assert(await evaluate('() => window.fixtureInit ?? null') === null, 'Init script leaked into independent reload');
    await focus('after navigation and tool input', tabId);
    const code = `
      const input = ${JSON.stringify(args)};
      const pending = await tools.evaluate_script({ ...input, function: "() => { window.confirmed = confirm('Fixture confirm'); return window.confirmed; }" });
      const replied = await tools.handle_dialog({ ...input, dialogId: pending.dialogId, action: 'accept' });
      const read = await tools.evaluate_script({ ...input, function: '() => window.confirmed' });
      const automatic = await tools.evaluate_script({ ...input, function: "() => prompt('Fixture prompt')", dialogAction: 'fixture answer' });
      return { pending, replied, read, automatic };`;
    const result = await executeCode(code, new AbortController().signal, primary);
    assert(result.ok, result.text);
    const dialogs = JSON.parse(result.text);
    assert(dialogs.pending.status === 'dialog_pending' && dialogs.pending.when === 'during' && dialogs.replied.status === 'ok' &&
      dialogs.read.value === true && dialogs.automatic.value === 'fixture answer', JSON.stringify(dialogs));
    stages.push({ stage: 'Code Mode dialog continuation and automatic prompt answer', dialogs });
    const leave = uid(await snapshot(), 'Snapshot target');
    success(await call('click', { ...args, uid: leave }), 'beforeunload activation');
    assert(await evaluate(`() => { addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = ''; }); return navigator.userActivation.hasBeenActive; }`), 'Trusted click did not activate the document');
    const nextUrl = `${local}?actions-3`;
    const leaving = await call('navigate_page', { ...args, url: nextUrl });
    assert(leaving.status === 'dialog_pending' && leaving.when === 'during' && leaving.type === 'beforeunload', JSON.stringify(leaving));
    success(await call('handle_dialog', { ...args, dialogId: leaving.dialogId, action: 'dismiss' }), 'stay on page');
    assert(await evaluate('() => location.search') === '?actions-2', 'Dismissing beforeunload left the document');
    const beforeUnload = success(await call('navigate_page', {
      ...args, url: nextUrl, handleBeforeUnload: 'accept', initScript: 'window.leaveInit = true;',
    }), 'beforeunload automatic');
    assert(await evaluate('() => window.leaveInit') === true, 'Accepting beforeunload lost the init script');
    stages.push({ stage: 'beforeunload automatic', receipt: beforeUnload });
    await focus('after dialogs', tabId);
    const foreground = success(await call('list_pages'), 'list').pages.find((tab: any) => tab.url === `${local}?foreground`);
    const visibility = success(await call('evaluate_script', { pageId: foreground.pageId, function: '() => document.body.innerText' }), 'foreground visibility').value;
    assert(visibility.includes('hidden: 0'), visibility);
    const selected = success(await call('select_page', { ...args, bringToFront: true }), 'select');
    const selectedId = Number(pageId.split(':').at(-1));
    assert(selected.activation.status === 'confirmed' && selected.foreground.status === 'confirmed', JSON.stringify(selected));
    await focus('after explicit select', selectedId);
    success(await call('close_page', args), 'close');
    await focus('after close', tabId);
    assert((await call('take_snapshot', args)).code === 'PAGE_UNAVAILABLE', 'Closed tab ID remained usable');
    evidence.ok = true;
  } catch (error) { evidence.error = error instanceof Error ? error.message : String(error); }
  await fetch(new URL('/edge-browser-tools-report', local), { method: 'POST', body: JSON.stringify(evidence) });
}
