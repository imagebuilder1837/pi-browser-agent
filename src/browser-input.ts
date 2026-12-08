import type { Protocol } from 'devtools-protocol';
import { BrowserAction, ToolFailure } from './browser-cdp.ts';
import type { DocumentSession } from './browser-elements.ts';
import { captureScreenshot } from './browser-screenshot.ts';

export async function viewport(action: BrowserAction) {
  return (await action.command<Protocol.Page.GetLayoutMetricsResponse>('Page.getLayoutMetrics')).cssVisualViewport;
}

type Point = { x: number; y: number };
// A cold background document may acknowledge input before its compositor can deliver it.
const preparePointer = (action: BrowserAction) => captureScreenshot(action);

export async function clickAt(doc: DocumentSession, point: Point, dblClick: boolean) {
  const action = doc.action;
  const checkBounds = async () => {
    const { clientWidth, clientHeight } = await viewport(action);
    if (!(point.x >= 0 && point.y >= 0 && point.x < clientWidth && point.y < clientHeight)) {
      throw new ToolFailure('OUT_OF_BOUNDS', 'Click coordinates are outside the current viewport in CSS pixels.', { clientWidth, clientHeight });
    }
  };
  await checkBounds();
  await preparePointer(action);
  await checkBounds();
  await doc.ensureCurrent();
  await dispatchPointer(action, point, dblClick ? 2 : 1);
}

export async function dispatchPointer(action: BrowserAction, point: Point, clicks: 0 | 1 | 2) {
  if (!clicks) {
    const moved = action.command('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, 'move_pointer');
    // Hidden tabs can queue mouse movement until a frame is produced.
    void preparePointer(action).catch(() => {});
    await moved;
    return;
  }
  for (let count = 1; count <= clicks; count++) {
    await action.command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: count }, 'press_pointer');
    await action.command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: count }, 'release_pointer');
  }
}

export async function pointAt(doc: DocumentSession, node: { objectId: string }, click: boolean) {
  const action = doc.action;
  if (!await doc.call(function (this: Element) { return this instanceof Element && this.isConnected; }, node.objectId)) {
    throw new ToolFailure('NOT_INTERACTABLE', 'The reference has no element hit target.');
  }
  if (click && await doc.call(function (this: Element) { return Boolean(this.closest(':disabled,[aria-disabled="true"]')); }, node.objectId)) {
    throw new ToolFailure('ELEMENT_DISABLED', 'The element is disabled.');
  }
  await action.command('DOM.scrollIntoViewIfNeeded', { objectId: node.objectId }, 'scroll_to_element');
  await preparePointer(action);
  const view = await viewport(action);
  const hit = await doc.call(function (this: Element, view: Protocol.Page.VisualViewport, click: boolean) {
    if (!this.isConnected || this.ownerDocument !== document) return { code: 'STALE_REFERENCE' };
    if (click && this.closest(':disabled,[aria-disabled="true"]')) return { code: 'ELEMENT_DISABLED' };
    for (const rect of this.getClientRects()) {
      const left = Math.max(0, rect.left - view.offsetX), right = Math.min(view.clientWidth, rect.right - view.offsetX);
      const top = Math.max(0, rect.top - view.offsetY), bottom = Math.min(view.clientHeight, rect.bottom - view.offsetY);
      if (right <= left || bottom <= top) continue;
      const x = (left + right) / 2, y = (top + bottom) / 2;
      let hit: Element | null = document.elementFromPoint(x + view.offsetX, y + view.offsetY);
      while (hit?.shadowRoot) {
        const child: Element | null = hit.shadowRoot.elementFromPoint(x + view.offsetX, y + view.offsetY);
        if (!child || child === hit) break;
        hit = child;
      }
      for (let current = hit; current;) {
        if (this.contains(current)) return { point: { x, y } };
        const root = current.getRootNode();
        current = root instanceof ShadowRoot ? root.host : null;
      }
    }
    return { code: 'NOT_HITTABLE' };
  }, node.objectId, [view, click]);
  if (!hit.point) throw new ToolFailure(hit.code!, 'The element changed, is disabled, or cannot be hit in the viewport.');
  return hit.point;
}

const modifiers = { Alt: [1, 18], Control: [2, 17], Meta: [4, 91], Shift: [8, 16] } as const;
const namedKeys: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
};

export function keyEvents(chord: string): Protocol.Input.DispatchKeyEventRequest[] {
  const parts = chord.split('+');
  const base = parts.pop()!;
  let bits = 0;
  const down: Protocol.Input.DispatchKeyEventRequest[] = [];
  for (const name of parts) {
    const modifier = Object.hasOwn(modifiers, name) ? modifiers[name as keyof typeof modifiers] : undefined;
    if (!modifier || bits & modifier[0]) throw new ToolFailure('INVALID_KEY', 'Specify a key with distinct Alt, Control, Meta or Shift modifiers.');
    bits |= modifier[0];
    down.push({ type: 'rawKeyDown', modifiers: bits, key: name, code: `${name}Left`, windowsVirtualKeyCode: modifier[1] });
  }
  let key = base, code = base, virtual = Object.hasOwn(namedKeys, base) ? namedKeys[base] : undefined;
  if (/^[a-z]$/i.test(base)) {
    virtual = base.toUpperCase().charCodeAt(0);
    key = bits & 8 ? base.toUpperCase() : base.toLowerCase();
    code = `Key${base.toUpperCase()}`;
  } else if (/^\d$/.test(base)) {
    virtual = base.charCodeAt(0);
    code = `Digit${base}`;
    if (bits & 8) key = ')!@#$%^&*('[Number(base)];
  } else if (/^F(?:[1-9]|1[0-2])$/.test(base)) virtual = 111 + Number(base.slice(1));
  else if (base === 'Space' || base === ' ') { key = ' '; code = 'Space'; virtual = 32; }
  else if (base.length === 1 && /^[!-~]$/.test(base)) {
    const punctuation = [['`~', 'Backquote', 192], ['-_', 'Minus', 189], ['=+', 'Equal', 187], ['[{', 'BracketLeft', 219],
      [']}', 'BracketRight', 221], ['\\|', 'Backslash', 220], [';:', 'Semicolon', 186], ['\'"', 'Quote', 222],
      [',<', 'Comma', 188], ['.>', 'Period', 190], ['/?', 'Slash', 191]] as const;
    const pair = punctuation.find(([chars]) => chars.includes(base));
    if (pair) { [ , code, virtual] = pair; if (bits & 8) key = pair[0][1]; }
    else if (')!@#$%^&*('.includes(base)) {
      const digit = ')!@#$%^&*('.indexOf(base);
      code = `Digit${digit}`; virtual = 48 + digit;
    }
  }
  if (virtual === undefined) throw new ToolFailure('INVALID_KEY', 'Use a named navigation key, function key, or a printable US keyboard key.');
  const params = { key, code, windowsVirtualKeyCode: virtual, modifiers: bits };
  const text = (bits & 7) ? undefined : key.length === 1 ? key : key === 'Enter' ? '\r' : undefined;
  const up: Protocol.Input.DispatchKeyEventRequest[] = [{ ...params, type: 'keyUp' }];
  for (const event of [...down].reverse()) {
    bits &= ~modifiers[event.key as keyof typeof modifiers][0];
    up.push({ ...event, modifiers: bits, type: 'keyUp' });
  }
  return [...down, { ...params, type: text === undefined ? 'rawKeyDown' : 'keyDown', text }, ...up];
}

export async function pressKey(action: BrowserAction, events: Protocol.Input.DispatchKeyEventRequest[]) {
  for (const event of events) await action.command('Input.dispatchKeyEvent', event, `${event.type}:${event.key}`);
}

export function insertText(action: BrowserAction, text: string) {
  return action.command('Input.insertText', { text }, 'insert_text');
}

export async function typeText(doc: DocumentSession, text: string) {
  if (!await doc.call(function () {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (el instanceof HTMLInputElement) return el.selectionStart !== null && !el.disabled && !el.readOnly;
    if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
    return el instanceof HTMLElement && el.isContentEditable;
  })) throw new ToolFailure('EDITABLE_FOCUS_REQUIRED', 'Focus a main-document editable field before typing.');
  await insertText(doc.action, text);
}

export async function fillControl(doc: DocumentSession, objectId: string, value: string, candidate: (node: number) => string) {
  const action = doc.action;
  const state = await doc.call(function (this: Element) {
    if (!this.isConnected) return { kind: 'stale' };
    if (this.matches(':disabled,[aria-disabled="true"]')) return { kind: 'disabled' };
    if (this instanceof HTMLSelectElement && !this.multiple) return { kind: 'select' };
    if (this instanceof HTMLInputElement && ['checkbox', 'radio'].includes(this.type)) return { kind: this.type, checked: this.checked };
    if (this instanceof HTMLTextAreaElement || this instanceof HTMLInputElement && this.selectionStart !== null) {
      return { kind: this.readOnly ? 'readonly' : 'text' };
    }
    return { kind: 'unsupported' };
  }, objectId);
  switch (state.kind) {
    case 'stale': throw new ToolFailure('STALE_REFERENCE', 'The field is no longer in the document.');
    case 'disabled': throw new ToolFailure('ELEMENT_DISABLED', 'The field is disabled.');
    case 'readonly': throw new ToolFailure('ELEMENT_READ_ONLY', 'The field is read-only.');
    case 'unsupported': throw new ToolFailure('UNSUPPORTED_CONTROL', 'Fill supports native editable text fields, checkboxes, radio buttons and single-select fields.');
    case 'checkbox':
    case 'radio':
      if (value !== 'true' && !(value === 'false' && state.kind === 'checkbox')) {
        throw new ToolFailure('INVALID_VALUE', state.kind === 'radio' ? 'Use "true" for a radio button.' : 'Use "true" or "false" for a checkbox.');
      }
      if ((value === 'true') !== state.checked) await dispatchPointer(action, await pointAt(doc, { objectId }, true), 1);
      return;
    case 'text': {
      const selection = await doc.call(function (this: HTMLInputElement | HTMLTextAreaElement) {
        if (!this.isConnected || this.readOnly || this.matches(':disabled')) return false;
        this.focus({ preventScroll: true });
        const root = this.getRootNode() as Document | ShadowRoot;
        if (!this.isConnected || root.activeElement !== this) return false;
        this.select();
        return this.isConnected && root.activeElement === this;
      }, objectId, [], 'focus_and_select_text');
      if (!selection) throw new ToolFailure('EDITABLE_FOCUS_REQUIRED', 'The field could not retain focus.');
      if (value) await insertText(action, value);
      else await pressKey(action, keyEvents('Backspace'));
      return;
    }
    case 'select': {
      const matches = await doc.invoke('function (label) { return Array.from(this.options).filter(option => option.label === label); }',
        [{ value }], objectId, undefined, true);
      const entries = await action.command<Protocol.Runtime.GetPropertiesResponse>('Runtime.getProperties', {
        objectId: matches.objectId, ownProperties: true,
      });
      const ids = entries.result.filter(entry => /^\d+$/.test(entry.name) && entry.value?.objectId).map(entry => entry.value!.objectId!);
      if (!ids.length) throw new ToolFailure('OPTION_NOT_FOUND', 'No option matches the given label exactly.');
      if (ids.length === 1) { await selectOption(doc, ids[0]); return; }
      const candidates = [];
      for (const id of ids) {
        const { node } = await action.command<Protocol.DOM.DescribeNodeResponse>('DOM.describeNode', { objectId: id });
        const location = await doc.call(function (this: HTMLOptionElement) {
          return { group: this.parentElement instanceof HTMLOptGroupElement ? this.parentElement.label : null, index: this.index };
        }, id);
        candidates.push({ uid: candidate(node.backendNodeId), ...location });
      }
      throw new ToolFailure('AMBIGUOUS_OPTION', 'Multiple options match exactly. Click a candidate uid (index is zero-based).', { candidates });
    }
  }
}

export async function selectOption(doc: DocumentSession, objectId: string) {
  const result = await doc.call(function (this: HTMLOptionElement) {
    if (!this.isConnected) return 'STALE_REFERENCE';
    const select = this.closest('select');
    if (!select || select.multiple) return 'UNSUPPORTED_CONTROL';
    if (this.matches(':disabled') || select.matches(':disabled')) return 'ELEMENT_DISABLED';
    if (select.selectedIndex !== this.index) {
      select.selectedIndex = this.index;
      select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return 'ok';
  }, objectId, [], 'select_option');
  if (result !== 'ok') throw new ToolFailure(result, 'The option is stale, disabled, or outside a native single-select control.');
}
