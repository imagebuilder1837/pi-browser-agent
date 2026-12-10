import type { AgentEvent } from '@earendil-works/pi-agent-core';
import type { Message, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { CodemodeOutcome, CodemodeStore } from '../codemode/execute.ts';
import { runPrompt, type QueueKind, type RunModel } from './run.ts';
import type { ModelRef } from '../providers/contracts.ts';
import type { PendingTool, QueuedMessage, RunView, SessionRecord, SessionStore } from './session-store.ts';

export type PanelCommand = { sessionId: string } & (
  { kind: 'create-session' }
  | { kind: 'select-model'; model: ModelRef }
  | { kind: 'run'; model: ModelRef; windowId: number; id: string; text: string }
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
  resolveModel(ref: ModelRef): RunModel | undefined;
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
const emptySession = (id: string): SessionRecord => ({
  id, messages: [], execution: { pendingTools: [], userIds: {} }, queue: [], store: {},
});
const ongoing = (run: RunView | undefined) => run?.status === 'running' || run?.status === 'stopping';
const messageText = (message: Message) => typeof message.content === 'string' ? message.content :
  message.content.filter(part => part.type === 'text').map(part => part.text).join('');
const appendUser = (session: SessionRecord, id: string, message: UserMessage): SessionRecord => ({
  ...session, messages: [...session.messages, message], execution: {
    ...session.execution, userIds: { ...session.execution.userIds, [session.messages.length]: id },
  },
});

function appendResult(session: SessionRecord, message: ToolResultMessage): SessionRecord {
  return { ...session, messages: [...session.messages, message], execution: {
    ...session.execution, pendingTools: session.execution.pendingTools.filter(tool => tool.id !== message.toolCallId),
  } };
}

function recoverTools(session: SessionRecord): SessionRecord {
  if (!session.execution.pendingTools.length) return session;
  const recovered: ToolResultMessage[] = session.execution.pendingTools.map(tool => ({
    role: 'toolResult', toolCallId: tool.id, toolName: tool.name, isError: true, timestamp: Date.now(),
    details: tool.status === 'started' ? 'unknown' : 'not-executed',
    content: [{ type: 'text', text: tool.status === 'started'
      ? 'Result unknown; the tool began, but no result was saved.' : 'Tool not executed.' }],
  }));
  return { ...session, messages: [...session.messages, ...recovered], execution: { ...session.execution, pendingTools: [] } };
}

type ToolView = { id: string; name: string; text?: string; status: PendingTool['status'] | 'unknown' | 'not-executed' | 'succeeded' | 'error' };
type HistoryView = { role: 'user'; id: string; text: string } | { role: 'assistant'; text: string; tools: ToolView[] };

function historyView(session: SessionRecord, active: boolean) {
  let currentTools: ToolView[] = [];
  const history: HistoryView[] = [];
  for (const [index, message] of session.messages.entries()) {
    if (message.role === 'user') {
      currentTools = [];
      history.push({ role: 'user', id: session.execution.userIds[index], text: messageText(message) });
    } else if (message.role === 'assistant') {
      currentTools = message.content.flatMap((part): ToolView[] => part.type === 'toolCall'
        ? [{ id: part.id, name: part.name, status: 'intent' }] : []);
      history.push({ role: 'assistant', text: messageText(message), tools: currentTools });
    } else if (message.role === 'toolResult') {
      const tool = currentTools.find(tool => tool.id === message.toolCallId);
      if (!tool) continue;
      if (message.details === 'unknown' || message.details === 'not-executed') tool.status = message.details;
      else Object.assign(tool, { status: message.isError ? 'error' : 'succeeded', text: messageText(message) });
    }
  }
  for (const pending of session.execution.pendingTools) {
    const tool = currentTools.find(tool => tool.id === pending.id);
    if (tool) tool.status = active ? pending.status : pending.status === 'started' ? 'unknown' : 'not-executed';
  }
  return history;
}

export function createSessions({ store, resolveModel, executeCode, changed }: SessionOptions) {
  const rows = new Map<string, SessionRecord>();
  const activeRuns = new Map<string, ActiveRun>();
  const turns = new Map<string, Promise<void>>();
  const returns = new Map<string, { sessionId: string; panel: SessionPanel }>();

  async function save(session: SessionRecord) {
    await store.save(session);
    rows.set(session.id, session);
  }
  const ready = (async () => {
    for (const saved of await store.load()) {
      const run = saved.execution.run;
      if (ongoing(run) || saved.execution.pendingTools.length || saved.queue.some(item => item.state !== 'review')) {
        const recovered = recoverTools(saved);
        await save({ ...recovered, execution: { ...recovered.execution, run: run && ongoing(run)
          ? { ...run, status: 'interrupted' } : run }, queue: saved.queue.map(review) });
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
      const savedRun = session.execution.run;
      const run = savedRun && { ...savedRun, status: active?.controller.signal.aborted ? 'stopping' as const :
        !active && ongoing(savedRun) ? 'failed' as const : savedRun.status };
      const queue = session.queue.map(item => queueState(item, active) === 'review' ? review(item) : item);
      return { id: session.id, model: session.model, run, queue, partial: active?.partial,
        history: historyView(session, !!active) };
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
          await save({ ...appendUser(current, id, message), queue: current.queue.filter(item => item.id !== id) });
          taken.delete(message);
        } else if (message.role === 'assistant') {
          active.partial = undefined;
          if (message.stopReason === 'aborted' || message.stopReason === 'error') return;
          const pendingTools = message.content.flatMap((part): PendingTool[] => part.type === 'toolCall'
            ? [{ id: part.id, name: part.name, status: 'intent' }] : []);
          await save({ ...current, messages: [...current.messages, message], execution: { ...current.execution, pendingTools } });
        } else if (message.role === 'toolResult') {
          // Only Pi's results for calls that never entered Code Mode are still pending here.
          if (!current.execution.pendingTools.some(tool => tool.id === message.toolCallId && tool.status === 'intent')) return;
          await save(appendResult(current, message));
        }
        changed();
      });
    }
    const result = await runPrompt({ model, prompt, history: session.messages.slice(0, -1),
      signal, takeMessages, onEvent,
      async executeCode(callId, code) {
        try {
          const savedStore = await inSession(sessionId, async () => {
            signal.throwIfAborted();
            const current = rows.get(sessionId)!;
            const tools = current.execution.pendingTools;
            if (!tools.some(tool => tool.id === callId && tool.status === 'intent')) throw new Error('Missing tool intent');
            await save({ ...current, execution: { ...current.execution,
              pendingTools: tools.map(tool => tool.id === callId ? { ...tool, status: 'started' } : tool) } });
            changed();
            return current.store;
          });
          signal.throwIfAborted();
          const outcome = await executeCode({ sessionId, windowId }, code, signal, savedStore);
          return await inSession(sessionId, async () => {
            signal.throwIfAborted();
            const current = rows.get(sessionId)!;
            const tool = current.execution.pendingTools.find(tool => tool.id === callId && tool.status === 'started');
            if (!tool) throw new Error('Missing started tool');
            const result: ToolResultMessage = {
              role: 'toolResult', toolCallId: callId, toolName: tool.name, timestamp: Date.now(), isError: !outcome.ok,
              content: [{ type: 'text', text: outcome.text }, ...(outcome.images ?? [])],
              details: { calls: outcome.calls.map(call => ({ ...call })) }, durationMs: outcome.durationMs,
            };
            const next = appendResult(current, result);
            if (outcome.ok) {
              const { set, delete: removed } = outcome.storeWrites;
              next.store = { ...next.store, ...set };
              for (const key of removed) delete next.store[key];
            }
            await save(next);
            changed();
            return result;
          });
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
        const recovered = recoverTools(current);
        await save({ ...recovered, execution: { ...recovered.execution, run: { id: active.id, status, ...(requestError && { requestError }) } },
          queue: current.queue.map(item => item.state === 'waiting' || item.state === 'taken' ? review(item) : item) });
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
          if (current.queue.some(item => item.id === input.id) || Object.values(current.execution.userIds).includes(input.id)) {
            panel.send({ kind: 'accepted', id: input.id });
            return;
          }
          if (!input.text.trim()) return rejected();
          if (input.kind === 'queue') {
            if (!active || active.id !== input.runId || active.controller.signal.aborted) return rejected();
            await save({ ...current, queue: [...current.queue, { id: input.id, text: input.text, kind: input.queue, state: 'waiting' }] });
          } else {
            if (active) return rejected();
            const model = resolveModel(input.model);
            if (!model) return rejected();
            const runId = crypto.randomUUID();
            const prompt = userMessage(input.text);
            const next = appendUser(recoverTools(current), input.id, prompt);
            next.model = input.model;
            next.execution.run = { id: runId, status: 'running' };
            next.queue = current.queue.map(item => queueState(item) === 'returning' ? item : review(item));
            await save(next);
            const running = { id: runId, controller: new AbortController() };
            activeRuns.set(id, running);
            void launch(next, prompt, input.windowId, model, running);
          }
          panel.send({ kind: 'accepted', id: input.id });
        } else if (input.kind === 'select-model') {
          if (active || !resolveModel(input.model)) return rejected();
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

  return { ready, views, command, disconnect };
}

export type SessionView = ReturnType<ReturnType<typeof createSessions>['views']>[number];
