import { browserToolInvoker } from '../../src/browser-tool-client.ts';
import type { BrowserToolName } from '../../src/browser-tool-contract.ts';
import { executeCode } from '../../src/codemode.ts';
import { checkVisualTools } from './edge-visual-offscreen.ts';

const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
chrome.runtime.onMessage.addListener(message => {
  if (message.kind === 'run-browser-tool-fixture') void run(message);
});

async function run({ tabId, windowId, local, visual }: { tabId: number; windowId: number; local: string; visual: boolean }) {
  const evidence: Record<string, unknown> = { edge: navigator.userAgent, stages: [] };
  const stages = evidence.stages as unknown[];
  const primary = browserToolInvoker({ sessionId: 'edge-primary', windowId });
  const other = browserToolInvoker({ sessionId: 'edge-other', windowId });
  const call = (name: BrowserToolName, args?: object, invoke = primary) => invoke(name, args, new AbortController().signal) as Promise<any>;
  const success = (receipt: any, at: string) => {
    assert(receipt?.status === 'ok', `${at}: ${JSON.stringify(receipt)}`);
    return receipt;
  };
  let targetTabId: number | undefined;
  const observeFocus = (stage?: string) => chrome.runtime.sendMessage({ kind: 'observe-fixture-focus', windowId, stage, targetTabId });
  const focus = async (stage: string, active: number, requireWindowFocus = true) => {
    const observed = await observeFocus(stage);
    assert(observed.active === active && (!requireWindowFocus || observed.focused), `${stage}: ${JSON.stringify(observed)}`);
    stages.push({ stage, focused: observed.focused, expectedTabActive: true });
  };
  const expectedActivations: { stage: string; tabId: number }[] = [];
  const beforeUnloadStages: string[] = [];
  async function exercise() {
    await focus('before', tabId);
    const opened = success(await call('new_page', { url: `${local}?${visual ? 'visual' : 'actions-1'}` }), 'open');
    const { pageId } = opened;
    const backgroundTabId = targetTabId = Number(pageId.split(':').at(-1));
    const args = { pageId };
    assert(opened.navigation.status === 'committed' && opened.readiness.status === 'ready', JSON.stringify(opened));
    if (visual) {
      await focus('before visual tools', tabId, false);
      stages.push(await checkVisualTools(local, windowId, primary, pageId));
      await focus('after visual tools', tabId, false);
      const foreground = success(await call('list_pages'), 'list').pages.find((tab: any) => tab.url === `${local}?foreground-visual`);
      const visibility = success(await call('evaluate_script', {
        pageId: foreground.pageId, function: '() => document.body.innerText',
      }), 'foreground visibility').value;
      assert(visibility.includes('hidden: 0'), visibility);
      stages.push({ stage: 'original tab visibility', hiddenTransitions: 0 });
      success(await call('close_page', args), 'close visual tab');
      await focus('after close', tabId, false);
      return;
    }
    const evaluate = async (fn: string, extras = {}) => success(await call('evaluate_script', { ...args, function: fn, ...extras }), fn).value;
    const snapshot = async () => success(await call('take_snapshot', args), 'snapshot').snapshot as string;
    const uid = (tree: string, title: string) => {
      const line = tree.split('\n').find(line => line.includes(` "${title}"`));
      const result = line?.match(/uid=(\S+)/)?.[1];
      assert(result, `missing ${title} in ${tree}`);
      return result!;
    };
    const events = async (type: string, id: string) => (await evaluate('() => fixtureEvents')).filter((item: any) => item.type === type && item.id === id && item.trusted);
    const singleClick = async (stage: string) => {
      const clicks = await events('click', 'click');
      assert(clicks.length === 1, `${stage}: expected one trusted click, got ${clicks.length}`);
      return clicks[0];
    };
    const first = await snapshot();
    const click = uid(first, 'Snapshot target');
    const text = uid(first, 'Fixture text');
    const choices = uid(first, 'Fixture choices');
    assert(uid(await snapshot(), 'Snapshot target') === click, 'Snapshot UID changed for the same node');
    const foreign = await call('click', { ...args, uid: click }, other);
    assert(foreign.code === 'STALE_REFERENCE', JSON.stringify(foreign));
    success(await call('click', { ...args, uid: click }), 'first cold click');
    stages.push({ stage: 'first click after new_page', event: await singleClick('Cold page') });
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
    const [trustedInput] = await events('input', 'text');
    assert(trustedInput, 'Text fill did not deliver a trusted input');
    success(await call('press_key', { ...args, key: 'Control+A' }), 'select by chord');
    success(await call('type_text', { ...args, text: 'typed 文' }), 'typing');
    assert(await evaluate('() => document.querySelector("#text").value') === 'typed 文', 'Keyboard and typing did not replace text');
    success(await call('hover', { ...args, uid: uid(first, 'Hover target') }), 'scroll and hover');
    const [hover] = await events('pointerover', 'hover');
    const [key] = await events('keydown', 'text');
    assert(hover && key, 'Expected trusted pointerover and keydown');
    stages.push({ stage: 'form and input', confirmedFields: partial.form.completed.length, key, hover, trustedInput });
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
    stages.push({ stage: 'first click after navigation', event: await singleClick('Navigated page'), init: moved.initScript });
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
    for (const receipt of [dialogs.pending, dialogs.replied, dialogs.automatic]) assert(!receipt.browserLimitation, JSON.stringify(receipt));
    stages.push({ stage: 'Code Mode dialog continuation and automatic prompt answer', dialogs });
    await focus('after ordinary dialogs', tabId, false);
    const foreground = success(await call('list_pages'), 'list').pages.find((tab: any) => tab.url === `${local}?foreground`);
    const visibility = success(await call('evaluate_script', { pageId: foreground.pageId, function: '() => document.body.innerText' }), 'foreground visibility').value;
    assert(visibility.includes('hidden: 0'), visibility);

    const select = async (stage: string, id: string, selectedTabId: number, activeBefore: number) => {
      await focus(stage, activeBefore, false);
      assert(activeBefore !== selectedTabId, 'select_page must start with its target inactive');
      const selected = success(await call('select_page', { pageId: id, bringToFront: true }), stage);
      assert(selected.activation.status === 'confirmed' && selected.foreground.status === 'confirmed', JSON.stringify(selected));
      expectedActivations.push({ stage, tabId: selectedTabId });
      await focus(`after ${stage}`, selectedTabId);
      stages.push({ stage: `${stage} receipt`, targetWasInactive: true, activation: selected.activation, foreground: selected.foreground });
    };
    const observeBeforeUnload = async (stage: string, receipt: any) => {
      const { active } = await observeFocus();
      assert(active === tabId || active === backgroundTabId, `Unexpected active tab during ${stage}: ${active}`);
      const switched = active === backgroundTabId;
      assert(receipt.browserLimitation?.code === 'EDGE_BEFOREUNLOAD_MAY_ACTIVATE_TAB' &&
        receipt.browserLimitation.tabActivation === (switched ? 'inactive_to_active' : 'not_observed'), JSON.stringify(receipt));
      beforeUnloadStages.push(stage);
      if (switched) expectedActivations.push({ stage, tabId: backgroundTabId });
      return active as number;
    };
    const leave = uid(await snapshot(), 'Snapshot target');
    success(await call('click', { ...args, uid: leave }), 'beforeunload activation');
    await singleClick('Arming beforeunload');
    assert(await evaluate(`() => { addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = ''; }); return navigator.userActivation.hasBeenActive; }`), 'Trusted click did not activate the document');
    const nextUrl = `${local}?actions-3`;
    const pendingStage = 'beforeunload pending';
    await focus(pendingStage, tabId, false);
    const leaving = await call('navigate_page', { ...args, url: nextUrl });
    assert(leaving.status === 'dialog_pending' && leaving.when === 'during' && leaving.type === 'beforeunload', JSON.stringify(leaving));
    const activeWhilePending = await observeBeforeUnload(pendingStage, leaving);
    await observeFocus('beforeunload dismiss');
    const dismissed = success(await call('handle_dialog', { ...args, dialogId: leaving.dialogId, action: 'dismiss' }), 'stay on page');
    assert(dismissed.browserLimitation?.code === leaving.browserLimitation.code && dismissed.browserLimitation.tabActivation === 'not_observed', JSON.stringify(dismissed));
    const afterDismiss = await evaluate('() => location.search');
    assert(afterDismiss === '?actions-2', 'Dismissing beforeunload left the document');
    await focus('after beforeunload dismiss', activeWhilePending, false);
    stages.push({ stage: 'beforeunload pending and dismissed', pending: leaving, dismissed, afterDismiss });
    if (activeWhilePending === backgroundTabId) await select('explicit select before automatic answer', foreground.pageId, tabId, backgroundTabId);

    const automaticStage = 'beforeunload automatic';
    await focus(automaticStage, tabId, false);
    const beforeUnload = success(await call('navigate_page', {
      ...args, url: nextUrl, handleBeforeUnload: 'accept', initScript: 'window.leaveInit = true;',
    }), automaticStage);
    const activeAfterAutomatic = await observeBeforeUnload(automaticStage, beforeUnload);
    assert(beforeUnload.navigation.status === 'committed' && beforeUnload.readiness.status === 'ready' &&
      beforeUnload.initScript.execution === 'observed' && beforeUnload.initScript.cleanup === 'removed', JSON.stringify(beforeUnload));
    assert(await evaluate('() => window.leaveInit') === true, 'Accepting beforeunload lost the init script');
    await focus('after beforeunload automatic', activeAfterAutomatic, false);
    stages.push({ stage: automaticStage, receipt: beforeUnload });
    if (activeAfterAutomatic === tabId) await select('explicit select fixture page', pageId, backgroundTabId, tabId);
    await select('explicit select before closing', foreground.pageId, tabId, backgroundTabId);
    success(await call('close_page', args), 'close background tab');
    await focus('after close', tabId);
    assert((await call('take_snapshot', args)).code === 'PAGE_UNAVAILABLE', 'Closed tab ID remained usable');
  }
  try { await exercise(); }
  catch (error) { evidence.error = error instanceof Error ? error.message : String(error); }
  const trace = evidence.focusTrace = await chrome.runtime.sendMessage({ kind: 'finish-fixture-focus-trace', windowId });
  if (!evidence.error) {
    try {
      const activations = trace.filter((entry: any) => entry.event === 'tab activated');
      assert(activations.length === expectedActivations.length && expectedActivations.every(({ stage, tabId }, index) =>
        activations[index].stage === stage && activations[index].tabId === tabId), `Unexpected activation sequence: ${JSON.stringify(activations)}`);
      for (const stage of beforeUnloadStages) {
        const opening = trace.findIndex((entry: any) => entry.stage === stage && entry.event === 'native beforeunload opened');
        const activation = trace.findIndex((entry: any) => entry.stage === stage && entry.event === 'tab activated');
        const close = trace.findIndex((entry: any, index: number) => index > opening && entry.event === 'dialog closed');
        assert(opening >= 0 && close > opening && (activation < 0 || (opening < activation && activation < close)), `Unexpected native dialog sequence: ${stage}`);
      }
      evidence.ok = true;
    } catch (error) { evidence.error = error instanceof Error ? error.message : String(error); }
  }
  await fetch(new URL('/edge-browser-tools-report', local), { method: 'POST', body: JSON.stringify(evidence) });
}
