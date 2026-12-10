import type { PanelCommand, PanelMessage } from '../extension-messages.ts';
import type { ModelRef } from '../providers/model-options.ts';
import type { QueueKind } from '../session/run.ts';

type Snapshot = Extract<PanelMessage, { kind: 'snapshot' }>;
type PanelProblem = Extract<PanelMessage, { kind: 'problem' }>['reason'];
type Redraw = 'session' | 'draft' | 'controls' | 'unavailable';
type Connection = { send(command: PanelCommand): void; disconnect(): void };
type EditSelection = [number, number];

interface Submission {
  id: string;
  sessionId: string;
  spans: [number, number][];
}
export interface PanelState {
  selected?: string;
  drafts: Record<string, string>;
  submission?: Submission;
  returning: Extract<PanelMessage, { kind: 'return' }>[];
}
interface Adapters {
  load(): Promise<PanelState | undefined>;
  save(state: PanelState): Promise<void>;
  changed(scope: Redraw): void;
  problem(reason?: PanelProblem): void;
}

const append = (draft: string, messages: { text: string }[]) =>
  [draft, ...messages.map(item => item.text)].filter(Boolean).join('\n');

export function createPanelController({ load, save, changed, problem }: Adapters) {
  let state: PanelState = { drafts: {}, returning: [] };
  let pendingWrites = Promise.resolve();
  let requestedSession: string | undefined;
  let snapshot: Snapshot | undefined;
  let connection: Connection | undefined;
  let lastSession: string | undefined;

  const session = () => snapshot?.sessions.find(item => item.id === state.selected) ?? snapshot?.sessions[0];

  function draft() {
    const id = session()?.id ?? lastSession ?? state.selected;
    const text = id ? state.drafts[id] ?? '' : '';
    const staged = snapshot ? state.returning.filter(item => item.sessionId === id) : [];
    return { text: append(text, staged.flatMap(item => item.messages)), readOnly: Boolean(staged.length) };
  }

  function canWrite(readOnly: boolean) {
    return Boolean(connection && session() && !state.submission && !readOnly);
  }

  function savePanel() {
    const value = structuredClone(state);
    const write = pendingWrites.then(() => save(value));
    pendingWrites = write.catch(() => { problem('session-storage-failed'); });
    return write;
  }

  function send(command: PanelCommand) {
    if (!connection) return;
    if (command.kind !== 'check-models') problem();
    try { connection.send(command); }
    catch { receive(); }
  }

  function submissionAccepted(submission: Submission) {
    let text = state.drafts[submission.sessionId] ?? '';
    for (const [start, end] of submission.spans.toReversed()) text = text.slice(0, start) + text.slice(end);
    state.drafts[submission.sessionId] = text;
    state.submission = undefined;
  }

  function trackDraftEdit(id: string, next: string, inputType: string, selection?: EditSelection) {
    const submission = state.submission;
    const previous = state.drafts[id] ?? '';
    if (submission?.sessionId === id) {
      // Only untouched spans still belong to the submitted text; replacement text is a new draft.
      const deleted = Math.max(previous.length - next.length, 0);
      let [from, to] = selection ?? [previous.length, 0];
      if (selection && from === to && inputType.endsWith('Backward')) from = Math.max(from - deleted, 0);
      if (selection && from === to && inputType.endsWith('Forward')) to = Math.min(to + deleted, previous.length);
      let prefix = 0;
      while (prefix < Math.min(from, next.length) && previous[prefix] === next[prefix]) prefix++;
      let suffix = 0;
      const limit = Math.min(previous.length - Math.max(to, prefix), next.length - prefix);
      while (suffix < limit && previous.at(-suffix - 1) === next.at(-suffix - 1)) suffix++;
      const replacedEnd = previous.length - suffix;
      const shift = next.length - previous.length;
      submission.spans = submission.spans.flatMap(([start, end]) => {
        const kept: [number, number][] = [];
        if (start < prefix) kept.push([start, Math.min(end, prefix)]);
        if (end > replacedEnd) kept.push([Math.max(start, replacedEnd) + shift, end + shift]);
        return kept;
      });
    }
    state.drafts[id] = next;
  }

  function reconcile(next: Snapshot, first: boolean) {
    let dirty = false;
    if (requestedSession && next.sessions.some(item => item.id === requestedSession)) {
      state.selected = requestedSession;
      requestedSession = undefined;
      dirty = true;
    }
    if (!state.selected && next.sessions.length) {
      state.selected = next.sessions[0].id;
      dirty = true;
    }
    const submitted = state.submission;
    if (submitted) {
      const row = next.sessions.find(item => item.id === submitted.sessionId);
      if (row?.queue.some(item => item.id === submitted.id) || row?.history.some(item => item.role === 'user' && item.id === submitted.id)) {
        submissionAccepted(submitted);
        dirty = true;
      } else if (first) {
        state.submission = undefined;
        dirty = true;
      }
    }
    state.returning = state.returning.filter(handoff => {
      const row = next.sessions.find(item => item.id === handoff.sessionId);
      if (!row || row.queue.some(item => item.returnId === handoff.returnId)) return true;
      // A missing message completed the handoff; a review item survived an unconfirmed handoff.
      const returned = handoff.messages.filter(message => !row.queue.some(item => item.id === message.id));
      state.drafts[row.id] = append(state.drafts[row.id] ?? '', returned);
      dirty = true;
      return false;
    });
    if (dirty) void savePanel().catch(() => {});
  }

  function receive(message?: PanelMessage) {
    if (!message) {
      lastSession = session()?.id;
      connection = undefined;
      snapshot = undefined;
      requestedSession = undefined;
      changed('unavailable');
      return;
    }
    if (message.kind === 'accepted') {
      if (state.submission?.id === message.id) {
        submissionAccepted(state.submission);
        void savePanel().catch(() => {});
        changed('draft');
      }
      return;
    }
    if (message.kind === 'problem') {
      problem(message.reason);
      if (state.submission && state.submission.id === message.submissionId) {
        state.submission = undefined;
        void savePanel().catch(() => {});
      }
      requestedSession = undefined;
      changed(snapshot ? 'controls' : 'unavailable');
      return;
    }
    if (message.kind === 'return') {
      state.returning.push(message);
      changed('draft');
      const owner = connection;
      void savePanel().then(() => {
        if (connection === owner) send({ kind: 'confirm-return', sessionId: message.sessionId, returnId: message.returnId });
      }, () => owner?.disconnect());
      return;
    }
    reconcile(message, !snapshot);
    snapshot = message;
    lastSession = undefined;
    changed('session');
  }

  function submit(text: string, model: ModelRef | undefined, windowId: number, kind: QueueKind) {
    const current = session();
    if (!current || !text.trim() || !canWrite(draft().readOnly)) return;
    const run = current.run;
    const message = { sessionId: current.id, id: crypto.randomUUID(), text };
    const command: PanelCommand | undefined = run?.status === 'running' ? { ...message, kind: 'queue', runId: run.id, queue: kind } :
      run?.status !== 'stopping' && model && snapshot ? { ...message, kind: 'run', windowId, model,
        providerRevision: snapshot.providerRevision } : undefined;
    if (!command) return;
    state.drafts[current.id] = text;
    state.submission = { sessionId: message.sessionId, id: message.id, spans: [[0, text.length]] };
    changed('controls');
    const owner = connection;
    void savePanel().then(() => {
      if (connection === owner) send(command);
    }, () => { state.submission = undefined; changed('controls'); });
  }

  return {
    async restore() { state = await load() ?? state; },
    connected(port: Connection) { connection = port; changed('controls'); },
    receive,
    view() {
      const currentDraft = draft();
      return { snapshot, current: session(), draft: currentDraft, canWrite: canWrite(currentDraft.readOnly),
        creatingSession: Boolean(requestedSession) };
    },
    submit,
    edit(text: string, inputType: string, selection?: EditSelection) {
      const current = session();
      if (!current) return;
      trackDraftEdit(current.id, text, inputType, selection);
      void savePanel().catch(() => {});
      changed('controls');
    },
    createSession() {
      requestedSession = crypto.randomUUID();
      send({ kind: 'create-session', sessionId: requestedSession });
      changed('controls');
    },
    selectSession(id: string) {
      state.selected = id;
      void savePanel().catch(() => {});
      changed('session');
    },
    checkModels: () => send({ kind: 'check-models' }),
    selectModel(model?: ModelRef) {
      const current = session();
      if (current && model && snapshot) send({ kind: 'select-model', sessionId: current.id, model, providerRevision: snapshot.providerRevision });
      changed('controls');
    },
    returnToDraft(id: string) {
      const current = session();
      if (current) send({ kind: 'return-to-draft', sessionId: current.id, id });
    },
    recall() {
      const current = session();
      if (current?.run?.status === 'running') send({ kind: 'recall', sessionId: current.id, runId: current.run.id });
    },
    stop() {
      const current = session();
      if (current?.run?.status === 'running') send({ kind: 'stop', sessionId: current.id, runId: current.run.id });
    },
  };
}
