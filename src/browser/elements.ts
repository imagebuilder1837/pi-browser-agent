import type { Protocol } from 'devtools-protocol';
import { BrowserAction, ToolFailure } from './cdp.ts';
import { isAuthorizationCallback } from '../subscription/openai-addresses.ts';

export function isWebUrl(url?: string) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !isAuthorizationCallback(parsed);
  } catch { return false; }
}

export async function mainFrame(action: BrowserAction) {
  return (await action.command<Protocol.Page.GetFrameTreeResponse>('Page.getFrameTree')).frameTree.frame;
}

export async function mainDocument(action: BrowserAction) {
  const page = action.page!;
  await action.run(() => page.runtime ??= page.send('Runtime.enable'));
  const frame = await mainFrame(action);
  const context = page.contexts.get(frame.id);
  if (!isWebUrl(frame.url)) throw new ToolFailure('PAGE_UNAVAILABLE', 'The main document is outside the browser tools’ scope.');
  if (!context || !frame.loaderId) throw new ToolFailure('DOCUMENT_UNAVAILABLE', 'The main document is changing or has no execution context.');
  return { frameId: frame.id, loaderId: frame.loaderId, context };
}

type MainDocument = Awaited<ReturnType<typeof mainDocument>>;
const sameDocument = (a: MainDocument, b: MainDocument) => a.frameId === b.frameId && a.loaderId === b.loaderId &&
  a.context.uniqueId === b.context.uniqueId;
const stale = () => new ToolFailure('STALE_REFERENCE', 'The element is no longer identified by the latest snapshot. Take another snapshot.');
const ok = <T extends object>(data: T) => ({ status: 'ok', ...data } as const);

export class DocumentSession {
  readonly objectGroup = crypto.randomUUID();
  readonly action: BrowserAction;
  readonly document: MainDocument;
  constructor(action: BrowserAction, document: MainDocument) {
    this.action = action;
    this.document = document;
  }
  async tree() {
    return (await this.action.command<Protocol.Accessibility.GetFullAXTreeResponse>('Accessibility.getFullAXTree', {
      frameId: this.document.frameId,
    })).nodes;
  }
  async ensureCurrent() {
    if (!sameDocument(this.document, await mainDocument(this.action))) throw stale();
  }
  async resolve(backendNodeId: number) {
    try {
      const { object } = await this.action.command<Protocol.DOM.ResolveNodeResponse>('DOM.resolveNode', {
        backendNodeId, objectGroup: this.objectGroup, executionContextId: this.document.context.id,
      });
      const id = object.objectId;
      if (id && await this.call(function (this: Node) { return this.isConnected && this.ownerDocument === document; }, id)) return id;
    } catch (error) {
      if (this.action.budget.aborted) throw error;
      this.action.checkDialog();
    }
    throw stale();
  }
  async invoke(functionDeclaration: string, args: Protocol.Runtime.CallArgument[] = [], objectId?: string, step?: string, remote = false) {
    const { result, exceptionDetails } = await this.action.command<Protocol.Runtime.CallFunctionOnResponse>('Runtime.callFunctionOn', {
      functionDeclaration, arguments: args, ...(objectId ? { objectId } : { uniqueContextId: this.document.context.uniqueId }),
      awaitPromise: true, returnByValue: !remote, objectGroup: this.objectGroup,
    }, step);
    if (exceptionDetails || result.unserializableValue !== undefined || (!remote && result.type !== 'undefined' && !('value' in result))) {
      throw new ToolFailure('SCRIPT_ERROR', 'The page function threw or returned a non-JSON value.');
    }
    return result;
  }
  async call<T>(fn: (...args: any[]) => T, objectId?: string, args: unknown[] = [], step?: string): Promise<Awaited<T>> {
    return (await this.invoke(fn.toString(), args.map(value => ({ value })), objectId, step)).value;
  }
  release() {
    try { void this.action.page!.send('Runtime.releaseObjectGroup', { objectGroup: this.objectGroup }).catch(() => {}); }
    catch { /* A detached debugger already released its objects. */ }
  }
}

type Snapshot = { document: MainDocument; nodes: Map<number, string>; uids: Map<string, number> };
export class PageSnapshots {
  private readonly sessions = new Map<string, Map<number, Snapshot>>();
  remove(tabId: number) { for (const snapshots of this.sessions.values()) snapshots.delete(tabId); }
  private latest(sessionId: string, tabId: number) { return this.sessions.get(sessionId)?.get(tabId); }
  async capture(sessionId: string, tabId: number, doc: DocumentSession) {
    const tree = await doc.tree();
    await doc.ensureCurrent();
    const previous = this.latest(sessionId, tabId);
    const snapshot: Snapshot = { document: doc.document, nodes: new Map(), uids: new Map() };
    const format = (node: Protocol.Accessibility.AXNode, depth: number) => {
      if (node.ignored) return '';
      const nodeId = node.backendDOMNodeId;
      const uid = nodeId === undefined ? undefined : this.reference(snapshot, nodeId,
        previous && sameDocument(previous.document, doc.document) ? previous.nodes.get(nodeId) : undefined);
      return `${'  '.repeat(depth)}${uid ? `uid=${uid} ` : ''}${node.role?.value ?? 'node'}` +
        `${node.name?.value ? ` ${JSON.stringify(node.name.value)}` : ''}${node.value?.value === undefined ? '' : ` value=${JSON.stringify(node.value.value)}`}`;
    };
    const nodes = new Map(tree.map(node => [node.nodeId, node]));
    const childIds = new Set(tree.flatMap(node => node.childIds ?? []));
    const lines: string[] = [];
    const visit = (id: string, depth: number) => {
      const node = nodes.get(id);
      if (!node) return;
      nodes.delete(id);
      const line = format(node, depth);
      if (line) lines.push(line);
      for (const child of node.childIds ?? []) visit(child, depth + (line ? 1 : 0));
    };
    for (const node of tree) if (!childIds.has(node.nodeId)) visit(node.nodeId, 0);
    let pages = this.sessions.get(sessionId);
    if (!pages) this.sessions.set(sessionId, pages = new Map());
    pages.set(tabId, snapshot);
    return ok({ snapshot: lines.join('\n') });
  }
  private reference(snapshot: Snapshot, backendNodeId: number, priorUid?: string) {
    const uid = snapshot.nodes.get(backendNodeId) ?? priorUid ?? crypto.randomUUID();
    snapshot.nodes.set(backendNodeId, uid);
    snapshot.uids.set(uid, backendNodeId);
    return uid;
  }
  async lookup(sessionId: string, tabId: number, doc: DocumentSession, uid: string) {
    const snapshot = this.latest(sessionId, tabId);
    const backendNodeId = snapshot?.uids.get(uid);
    if (!snapshot || backendNodeId === undefined || !sameDocument(snapshot.document, doc.document)) throw stale();
    return { backendNodeId, objectId: await doc.resolve(backendNodeId) };
  }
  candidate(sessionId: string, tabId: number, doc: DocumentSession, backendNodeId: number) {
    const snapshot = this.latest(sessionId, tabId);
    if (!snapshot || !sameDocument(snapshot.document, doc.document)) throw stale();
    return this.reference(snapshot, backendNodeId);
  }
}

export async function waitForText(doc: DocumentSession, text: string[], visible: boolean) {
  const matches = await doc.call(function (text: string[], visible: boolean) {
    const read = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
      if (!(node instanceof Element) || node.matches('script,style,template,noscript') ||
          (visible && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && getComputedStyle(node).display !== 'contents')) return '';
      return Array.from(node.childNodes, read).join('');
    };
    const content = document.body ? read(document.body) : '';
    return text.filter(candidate => content.includes(candidate));
  }, undefined, [text, visible]);
  const names = await doc.tree();
  for (const candidate of text) {
    if (matches.includes(candidate)) return candidate;
    for (const node of names) {
      if (node.ignored || node.name?.value !== candidate) continue;
      if (!visible) return candidate;
      if (node.backendDOMNodeId === undefined) continue;
      try {
        const id = await doc.resolve(node.backendDOMNodeId);
        if (await doc.call(function (this: Element) {
          return this instanceof Element && this.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
        }, id)) return candidate;
      } catch (error) { if (!(error instanceof ToolFailure && error.code === 'STALE_REFERENCE')) throw error; }
    }
  }
}
