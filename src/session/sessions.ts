import type { AgentEvent } from '@earendil-works/pi-agent-core';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import type { CodemodeOutcome, CodemodeStore } from '../codemode/execute.ts';
import { runPrompt, type QueueKind, type RunModel } from './run.ts';
import type { ProviderRename } from '../providers/configuration.ts';
import type { ModelRef } from '../providers/model-options.ts';
import type { QueuedMessage, SessionRecord, SessionStore, ToolRecord } from './session-store.ts';

export type PanelCommand = { sessionId: string } & (
  { kind: 'create-session' }
  | { kind: 'select-model'; model: ModelRef; providerRevision: number }
  | { kind: 'run'; model: ModelRef; providerRevision: number; windowId: number; id: string; text: string }
  | { kind: 'queue'; runId: string; queue: QueueKind; id: string; text: string }
  | { kind: 'stop'; runId: string }
  | { kind: 'recall'; runId: string }
  | { kind: 'return-to-draft'; id: string }
  | { kind: 'confirm-return'; returnId: string }
);
export type PanelReply = { kind: 'accepted'; id: string }
  | { kind: 'return'; sessionId: string; returnId: string; messages: Pick<QueuedMessage, 'id' | 'text'>[] }
  | { kind: 'problem'; reason: 'command-rejected' | 'session-storage-failed'; submissionId?: string };
export interface SessionPanel { send(reply: PanelReply): void; connected(): boolean }
export interface RunOrigin { sessionId: string; windowId: number }
export interface SessionOptions {
  store: SessionStore;
  isModelChoiceCurrent(command: Extract<PanelCommand, { kind: 'run' | 'select-model' }>): boolean;
  resolveModel(ref: ModelRef): RunModel | undefined | Promise<RunModel | undefined>;
  executeCode(origin: RunOrigin, code: string, signal: AbortSignal, store: CodemodeStore): Promise<CodemodeOutcome>;
  changed(): void;
}
interface ActiveRun {
  id: string;
  controller: AbortController;
  partial?: string;
  storageFailed?: boolean;
}

const userMessage = (content: string): UserMessage => ({ role: 'user', content, timestamp: Date.now() });
const review = (item: QueuedMessage): QueuedMessage => ({ ...item, state: 'review', returnId: undefined });
const emptySession = (id: string): SessionRecord => ({ id, history: [], queue: [], store: {} });
const ongoing = (run: SessionRecord['run']) => run?.status === 'running' || run?.status === 'stopping';
const messageText = (message: Message) => typeof message.content === 'string' ? message.content :
  message.content.filter(part => part.type === 'text').map(part => part.text).join('');

function transcript(session: SessionRecord): Message[] {
  return session.history.flatMap((entry): Message[] => {
    if (entry.role === 'user') return [entry.message];
    return [entry.message, ...entry.tools.map((tool): Message => ({
      role: 'toolResult', toolCallId: tool.id, toolName: tool.name, timestamp: entry.message.timestamp,
      isError: tool.status !== 'succeeded',
      content: [{ type: 'text', text: 'text' in tool ? tool.text : tool.status === 'started'
        ? 'Result unknown; the tool began, but no result was saved.' : 'Tool not executed.' }, ...('images' in tool ? tool.images ?? [] : [])],
    }))];
  });
}

function toolRecord(session: SessionRecord, id: string) {
  const entry = session.history.findLast(item => item.role === 'assistant');
  return entry?.role === 'assistant' ? entry.tools.find(tool => tool.id === id) : undefined;
}

function settleTool(tool: ToolRecord, result: Pick<CodemodeOutcome, 'text' | 'ok' | 'images'>) {
  Object.assign(tool, { status: result.ok ? 'succeeded' : 'error', text: result.text, ...(result.images && { images: result.images }) });
}

export function createSessions({ store, isModelChoiceCurrent, resolveModel, executeCode, changed }: SessionOptions) {
  const rows = new Map<string, SessionRecord>();
  const activeRuns = new Map<string, ActiveRun>();
  const turns = new Map<string, Promise<void>>();
  const returns = new Map<string, { sessionId: string; panel: SessionPanel }>();

  async function save(session: SessionRecord, durability?: IDBTransactionDurability) {
    await store.save(session, durability);
    rows.set(session.id, session);
  }
  const ready = (async () => {
    for (const saved of await store.load()) {
      if (ongoing(saved.run) || saved.queue.some(item => item.state !== 'review')) {
        const run = saved.run && ongoing(saved.run) ? { ...saved.run, status: 'interrupted' as const } : saved.run;
        await save({ ...saved, run, queue: saved.queue.map(review) });
      } else rows.set(saved.id, saved);
    }
    if (!rows.size) await save(emptySession(crypto.randomUUID()));
  })();

  function inSession<T>(id: string, operation: () => Promise<T> | T) {
    const result = (turns.get(id) ?? ready).then(operation);
    const next = result.then(() => {}, () => {});
    turns.set(id, next);
    void next.then(() => { if (turns.get(id) === next) turns.delete(id); });
    return result;
  }

  function queueState(item: QueuedMessage, active?: ActiveRun): QueuedMessage['state'] {
    if (item.state === 'returning' && item.returnId && returns.has(item.returnId)) return 'returning';
    if (item.state !== 'returning' && active) return item.state;
    return 'review';
  }

  function views() {
    return [...rows.values()].map(session => {
      const active = activeRuns.get(session.id);
      const run = session.run && { ...session.run, status: active?.controller.signal.aborted ? 'stopping' as const :
        !active && ongoing(session.run) ? 'failed' as const : session.run.status };
      const queue = session.queue.map(item => queueState(item, active) === 'review' ? review(item) : item);
      return { id: session.id, model: session.model, run, queue, partial: active?.partial,
        history: session.history.map(entry => entry.role === 'user' ?
          { role: entry.role, id: entry.id, text: messageText(entry.message) } :
          { role: entry.role, text: messageText(entry.message), tools: entry.tools.map(tool => ({
            id: tool.id, name: tool.name, ...('text' in tool && { text: tool.text }),
            status: entry.runId === run?.id && ongoing(run) ? tool.status :
              tool.status === 'started' ? 'unknown' as const : tool.status === 'intent' ? 'not-executed' as const : tool.status,
          })) }),
      };
    });
  }

  function stop(active: ActiveRun) {
    if (active.controller.signal.aborted) return;
    active.controller.abort();
    active.partial = undefined;
    changed();
  }

  async function launch(session: SessionRecord, prompt: UserMessage, windowId: number, model: RunModel, active: ActiveRun) {
    const sessionId = session.id;
    const signal = active.controller.signal;
    const taken = new Map<UserMessage, string>();
    async function takeMessages(kind: QueueKind) {
      return inSession(sessionId, async () => {
        if (signal.aborted) return [];
        const current = rows.get(sessionId)!;
        const items = current.queue.filter(item => item.state === 'waiting' && item.kind === kind);
        if (!items.length) return [];
        await save({ ...current, queue: current.queue.map(item => items.includes(item) ? { ...item, state: 'taken' } : item) });
        changed();
        return items.map(item => {
          const message = userMessage(item.text);
          taken.set(message, item.id);
          return message;
        });
      });
    }
    async function onEvent(event: AgentEvent) {
      if (event.type === 'message_update') {
        if (!signal.aborted && event.message.role === 'assistant') {
          const text = messageText(event.message);
          if (active.partial !== text) { active.partial = text; changed(); }
        }
        return;
      }
      if (event.type !== 'message_end' || event.message.role === 'system') return;
      const message = event.message;
      await inSession(sessionId, async () => {
        if (signal.aborted) return;
        const current = rows.get(sessionId)!;
        if (message.role === 'user') {
          const id = taken.get(message);
          if (!id) return; // The starting user message was saved with the Run.
          await save({ ...current, queue: current.queue.filter(item => item.id !== id),
            history: [...current.history, { role: 'user', id, message }] });
          taken.delete(message);
        } else if (message.role === 'assistant') {
          active.partial = undefined;
          if (message.stopReason === 'aborted' || message.stopReason === 'error') return;
          const tools = message.content.flatMap((part): ToolRecord[] => part.type === 'toolCall'
            ? [{ id: part.id, name: part.name, status: 'intent' }] : []);
          await save({ ...current, history: [...current.history, { role: 'assistant', runId: active.id, message, tools }] });
        } else if (message.role === 'toolResult') {
          const next = structuredClone(current);
          const tool = toolRecord(next, message.toolCallId);
          if (tool?.status !== 'intent') return;
          // Pi may reject a call before entering Code Mode (for example, invalid arguments).
          settleTool(tool, { ok: false, text: messageText(message) });
          await save(next);
        }
        changed();
      });
    }
    const result = await runPrompt({ model, prompt, history: transcript({ ...session, history: session.history.slice(0, -1) }),
      signal, takeMessages, onEvent,
      async executeCode(callId, code) {
        try {
          const savedStore = await inSession(sessionId, async () => {
            signal.throwIfAborted();
            const next = structuredClone(rows.get(sessionId)!);
            const tool = toolRecord(next, callId);
            if (tool?.status !== 'intent') throw new Error('Missing tool intent');
            tool.status = 'started';
            await save(next);
            changed();
            return next.store;
          });
          signal.throwIfAborted();
          const outcome = await executeCode({ sessionId, windowId }, code, signal, savedStore);
          await inSession(sessionId, async () => {
            signal.throwIfAborted();
            const next = structuredClone(rows.get(sessionId)!);
            settleTool(toolRecord(next, callId)!, outcome);
            if (outcome.ok) {
              const { set, delete: removed } = outcome.storeWrites;
              next.store = { ...next.store, ...set };
              for (const key of removed) delete next.store[key];
            }
            await save(next);
            changed();
          });
          return outcome;
        } catch (error) {
          if (!signal.aborted) {
            active.storageFailed = true;
            active.controller.abort();
          }
          throw error;
        }
      },
    });
    await inSession(sessionId, async () => {
      const current = rows.get(sessionId)!;
      const status = active.storageFailed ? 'failed' : result.status;
      const requestError = !active.storageFailed && result.status === 'failed' ? result.requestError : undefined;
      try {
        await save({ ...current, run: { id: active.id, status, ...(requestError && { requestError }) }, queue: current.queue.map(item =>
          item.state === 'waiting' || item.state === 'taken' ? review(item) : item) });
      } catch { /* Keep the last committed record so a new Offscreen can recover it. */ }
      finally {
        activeRuns.delete(sessionId);
        changed();
      }
    });
  }

  async function command(input: PanelCommand, panel: SessionPanel) {
    const id = input.sessionId;
    const submissionId = input.kind === 'run' || input.kind === 'queue' ? input.id : undefined;
    const rejected = () => panel.send({ kind: 'problem', reason: 'command-rejected', submissionId });
    try {
      await inSession(id, async () => {
        if (!panel.connected()) return;
        const current = rows.get(id);
        if (input.kind === 'create-session') {
          if (!current) { await save(emptySession(id)); changed(); }
          return;
        }
        if (!current) return rejected();
        const active = activeRuns.get(id);
        if (input.kind === 'confirm-return') {
          const handoff = returns.get(input.returnId);
          if (handoff?.panel !== panel || handoff.sessionId !== id) return rejected();
          await save({ ...current, queue: current.queue.filter(item => item.returnId !== input.returnId) });
          returns.delete(input.returnId);
        } else if (input.kind === 'recall' || input.kind === 'return-to-draft') {
          if (input.kind === 'recall' && (!active || active.id !== input.runId || active.controller.signal.aborted)) return rejected();
          const items = current.queue.filter(item => input.kind === 'recall' ? item.state === 'waiting' :
            queueState(item, active) === 'review' && item.id === input.id);
          if (!items.length) return;
          const returnId = crypto.randomUUID();
          returns.set(returnId, { sessionId: id, panel });
          try {
            await save({ ...current, queue: current.queue.map(item => items.includes(item) ?
              { ...item, state: 'returning', returnId } : item) });
          } catch (error) { returns.delete(returnId); throw error; }
          panel.send({ kind: 'return', sessionId: id, returnId, messages: items.map(({ id, text }) => ({ id, text })) });
        } else if (input.kind === 'stop') {
          if (!active || active.id !== input.runId) return rejected();
          stop(active);
          return;
        } else if (input.kind === 'queue' || input.kind === 'run') {
          if (current.queue.some(item => item.id === input.id) || current.history.some(entry => entry.role === 'user' && entry.id === input.id)) {
            panel.send({ kind: 'accepted', id: input.id });
            return;
          }
          if (!input.text.trim()) return rejected();
          if (input.kind === 'queue') {
            if (!active || active.id !== input.runId || active.controller.signal.aborted) return rejected();
            await save({ ...current, queue: [...current.queue, { id: input.id, text: input.text, kind: input.queue, state: 'waiting' }] });
          } else {
            if (active || !isModelChoiceCurrent(input)) return rejected();
            const model = await resolveModel(input.model);
            if (!model || !panel.connected()) return rejected();
            const runId = crypto.randomUUID();
            const prompt = userMessage(input.text);
            const next: SessionRecord = { ...current, model: input.model, run: { id: runId, status: 'running' },
              queue: current.queue.map(item => queueState(item) === 'returning' ? item : review(item)),
              history: [...current.history, { role: 'user', id: input.id, message: prompt }] };
            await save(next);
            const running = { id: runId, controller: new AbortController() };
            activeRuns.set(id, running);
            void launch(next, prompt, input.windowId, model, running);
          }
          panel.send({ kind: 'accepted', id: input.id });
        } else if (input.kind === 'select-model') {
          if (active || !isModelChoiceCurrent(input)) return rejected();
          await save({ ...current, model: input.model });
        }
        changed();
      });
    } catch { panel.send({ kind: 'problem', reason: 'session-storage-failed', submissionId }); }
  }

  async function disconnect(panel: SessionPanel) {
    await Promise.all([...returns].filter(([, owner]) => owner.panel === panel).map(([returnId, { sessionId }]) =>
      inSession(sessionId, async () => {
        if (!returns.has(returnId)) return;
        const current = rows.get(sessionId)!;
        try {
          await save({ ...current, queue: current.queue.map(item => item.returnId === returnId ? review(item) : item) });
        } finally {
          returns.delete(returnId);
          changed();
        }
      })));
  }

  async function renameProvider({ from, to }: ProviderRename) {
    await ready;
    let failed = false;
    for (const id of [...rows.keys()]) {
      try {
        await inSession(id, async () => {
          const session = rows.get(id)!;
          if (session.model?.provider === from) {
            // Configuration can clear its rename record as soon as every rewritten Session is durable.
            await save({ ...session, model: { ...session.model, provider: to } }, 'strict');
          }
        });
      } catch { failed = true; }
    }
    if (failed) throw new Error('Unable to rewrite Session providers');
  }

  return { ready, views, command, disconnect, renameProvider };
}

export type SessionView = ReturnType<ReturnType<typeof createSessions>['views']>[number];
